// The weather chip on `/kart` in the BUILT app: what the browser really sends, where the chip stands among the other
// controls, and that no other host is asked. The server under test has the weather OFF (`start-app.sh`), so that no
// test can reach MET Norway: a test switches it on in the page's own document and answers `/api/weather` itself. What
// is asked when, and what the forecast panel says, is the unit and component tests' (`tests/unit/weather-*.test.ts`,
// `tests/components/Weather*.test.ts`).
import { expect, test, type Page } from '@playwright/test';
import { axeViolations, faintControls, judge, lowContrast } from './accessibility';
import { openFinder, openHalf } from './follow-support';
import { steadyGeolocation } from './geolocation';
import { outings, ROUND, THROUGH, uuid, withoutForecast } from './outings-support';
import { askForPad, emptyCatalogue, jumpTo, liveMapReady, pan, zoneMade } from './support';
import { nowcast, stopping, weather, week } from './weather-support';

// Gjendesheim, a made-up position: its cell is 61.64, 8.31.
const HERE = { latitude: 61.6365, longitude: 8.3135, accuracy: 12 };
test.use({ permissions: ['geolocation'], geolocation: HERE });
test.beforeEach(({ context }) => steadyGeolocation(context));

/** Set to a directory to keep pictures of the chip and the panel there. */
const SHOTS = process.env.TURLINK_SHOTS;

async function openMap(page: Page, path = '/kart') {
    await page.goto(path);
    await expect(page.getByTestId('map-record')).toBeVisible();
    await liveMapReady(page);
}

const chip = (page: Page) => page.getByTestId('map-weather');

/** The chip is inside the window and apart from every control of the screen: the parts it lies over or under. */
const inTheWay = (page: Page) =>
    page.evaluate(() => {
        const own = document.querySelector('.map-weather')!.getBoundingClientRect();
        const problems: string[] = [];
        if (own.left < 0 || own.top < 0 || own.right > innerWidth || own.bottom > innerHeight)
            problems.push('outside the window');
        const others =
            '.map-header, .map-bar, .map-tools, .map-tools button, .map-scale > *, .map-credits-button > span, .map-sheet, ' +
            '.map-note, .app-toast, .map-live-controls, .map-finder:not([inert]), .route-zoom:not([inert])';
        for (const element of document.querySelectorAll<HTMLElement>(others)) {
            const box = element.getBoundingClientRect();
            if (!box.width || getComputedStyle(element).visibility === 'hidden') continue;
            const apart =
                own.right <= box.left + 0.5 ||
                box.right <= own.left + 0.5 ||
                own.bottom <= box.top + 0.5 ||
                box.bottom <= own.top + 0.5;
            if (!apart) problems.push(element.className.toString());
        }
        return problems;
    });

test('asks our own server for the cell alone, with no cookie and no referrer, and shows it', async ({
    page,
    context,
    baseURL,
}) => {
    await context.addCookies([{ name: 'turlink-probe', value: '1', url: baseURL! }]);
    const net = await weather(page, baseURL!);
    await openMap(page);

    await expect(chip(page)).toBeVisible();
    await expect(chip(page)).toHaveAccessibleName('Været her: −12° 12,3 mm. Lette regnbyger');
    const sent = net.asked[0]!;
    expect(new URL(sent.url()).search).toBe('?lat=61.64&lon=8.31');
    const headers = await sent.allHeaders();
    expect(headers.cookie).toBeUndefined();
    expect(headers.referer).toBeUndefined();

    const box = (await chip(page).boundingBox())!;
    expect(box.height).toBe(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
    // The symbol is drawn by the page itself: no icon file is asked for.
    await expect(chip(page).locator('.wx-symbol svg')).toBeVisible();
    await expect(chip(page).locator('img')).toHaveCount(0);
    expect(await axeViolations(page, '.map-weather')).toEqual([]);

    // Full screen takes it away; leaving it brings it back without asking again.
    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-fullscreen').click();
    await expect(chip(page)).toHaveCount(0);
    await page.getByTestId('map-fullscreen').click();
    await expect(chip(page)).toBeVisible();
    expect(net.asked).toHaveLength(1);
    expect(net.foreign).toEqual([]);
});

test('is gone when the map is zoomed far out', async ({ page, baseURL }) => {
    const net = await weather(page, baseURL!);
    await openMap(page);
    await expect(chip(page)).toBeVisible();

    const zoomOut = page.getByRole('button', { name: 'Zoom ut' });
    await expect(async () => {
        await zoomOut.click();
        await expect(chip(page)).toHaveCount(0, { timeout: 500 });
    }).toPass({ timeout: 30_000 });
    expect(net.foreign).toEqual([]);
});

test('a site with the weather off fetches nothing of it and asks nothing', async ({ page, baseURL }) => {
    const net = await weather(page, baseURL!, { on: false });
    await openMap(page);
    // Longer than the map takes to jump to the position, settle there and let a request leave.
    await page.waitForTimeout(3000);

    await expect(chip(page)).toHaveCount(0);
    expect(net.asked).toEqual([]);
    expect(net.rainAsked).toEqual([]);
    expect(net.texts).toEqual([]);
    expect(net.foreign).toEqual([]);
});

// The web map asks TurLink for the same rounded cell on either side of a hidden zone. Editing the zone itself says nothing.
test('weather stays on the map through a hidden zone, a reload and a close zoom', async ({ page, baseURL }) => {
    const net = await weather(page, baseURL!, { full: true, rain: nowcast });
    const asked = () => net.asked.map((request) => new URL(request.url()).search);
    const rain = () => net.rainAsked.map((request) => new URL(request.url()).search);
    const here = '?lat=61.64&lon=8.31';
    const south = '?lat=61.63&lon=8.31';
    await openMap(page, `/kart#14/${HERE.latitude}/${HERE.longitude}`);
    await expect(chip(page)).toBeVisible();

    await page.getByTestId('map-menu').click();
    await page.getByTestId('map-menu-settings').click();
    await page.getByTestId('map-zone-add').click();
    await expect(page.getByTestId('map-zone-placing')).toBeVisible();
    await expect(chip(page)).toHaveCount(0);
    await page.getByTestId('map-zone-confirm').click();
    await zoneMade(page);
    await expect(chip(page)).toBeVisible();
    // Give a request caused by saving the zone time to leave.
    await page.waitForTimeout(750);
    expect(asked()).toEqual([here]);
    expect(rain()).toEqual([here]);

    await page.reload();
    await liveMapReady(page);
    await expect(chip(page).locator('.map-weather-next')).toBeVisible();
    expect(asked()).toEqual([here, here]);
    expect(rain()).toEqual(asked());
    // The shortcut stays beside Close even when the location must stay out of the URL.
    await openPanel(page);
    const yr = page.getByTestId('map-weather-yr');
    await expect(yr).toBeVisible();
    await expect(yr).toHaveAttribute('href', 'https://www.yr.no/nb');
    await expect(page.locator('.map-yr + .wx-close')).toBeVisible();
    await expect(yr.locator('span')).toHaveCSS('border-top-color', 'rgb(0, 185, 241)');
    await expect(yr.locator('span')).toHaveCSS('color', 'rgb(255, 255, 255)');
    await page.getByTestId('map-weather-close').click();
    await expect(chip(page)).toBeVisible();

    const { width: wide, height: high } = page.viewportSize()!;
    for (const [across, down] of [
        [390, 844],
        [844, 390],
        [wide, high],
    ] as const) {
        await page.setViewportSize({ width: across, height: down });
        await page.waitForTimeout(750);
        await expect(chip(page)).toBeVisible();
    }
    expect(asked()).toEqual([here, here]);
    expect(rain()).toEqual(asked());

    // The same zoom on both sides of a cell boundary, then a centered zoom all the way in.
    await pan(page, 0, -240);
    await expect.poll(asked).toEqual([here, here, south]);
    await expect.poll(rain).toEqual(asked());
    await expect(chip(page)).toBeVisible();
    await pan(page, 0, 240);
    await expect.poll(asked).toEqual([here, here, south, here]);
    await expect.poll(rain).toEqual(asked());
    await expect(chip(page).locator('.map-weather-next')).toBeVisible();
    const zoom = page.getByTestId('map-zoom-in');
    for (let i = 0; i < 8 && (await zoom.isEnabled()); i++) {
        await zoom.click();
        await expect(chip(page)).toBeVisible();
    }
    await expect(zoom).toBeDisabled();
    await page.waitForTimeout(750);
    await expect(chip(page)).toBeVisible();
    expect(asked()).toEqual([here, here, south, here]);
    expect(rain()).toEqual(asked());
    expect(net.foreign).toEqual([]);
});

/** A small phone, a phone, a phone on its side, the iPad mini on its end, the first width with the finder's column, a desktop. */
const WIDTHS = [
    [320, 568],
    [390, 844],
    [667, 375],
    [744, 1133],
    [920, 1000],
    [1440, 900],
] as const;

for (const theme of ['dark', 'light'] as const) {
    test(`${theme}: lies over no other control, idle, with the finder and while a walk is recorded`, async ({
        page,
        baseURL,
    }) => {
        test.setTimeout(90_000);
        const net = await weather(page, baseURL!, { stale: true });
        await page.addInitScript((value) => localStorage.setItem('turlink-theme', value), theme);
        await page.setViewportSize({ width: 390, height: 844 });
        await openMap(page);
        await expect(chip(page)).toBeVisible();

        const everywhere = async (state: string) => {
            for (const [width, height] of WIDTHS) {
                await page.setViewportSize({ width, height });
                // The finder leaves a phone on its side a strip of map, with no room for the chip (R46).
                if (state === 'finder' && height <= 510 && width < 744) {
                    await expect(chip(page)).toHaveCount(0);
                    continue;
                }
                await expect(chip(page)).toBeVisible();
                await expect.poll(() => inTheWay(page), { message: `${state} at ${width}x${height}` }).toEqual([]);
                if (SHOTS && (width === 390 || width === 1440)) {
                    await page.waitForTimeout(500);
                    await page.screenshot({ path: `${SHOTS}/${theme}-${width}-${state}.png` });
                }
            }
        };

        await everywhere('idle');
        await page.getByTestId('map-find').click();
        await expect(page.getByTestId('map-finder')).toBeVisible();
        await everywhere('finder');
        await page.getByTestId('map-finder-close').click();

        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        await expect(page.getByTestId('map-screen')).toHaveAttribute('data-walk', /recording|waiting/);
        await everywhere('recording');
        expect(net.foreign).toEqual([]);
    });
}

// The buttons for moving the map are for who asks for them in the settings, and take more of a small window than the tools.
test('the chip and the buttons for moving the map stand apart, also in a window of 320 px', async ({
    page,
    baseURL,
}) => {
    await weather(page, baseURL!, { rain: nowcast });
    await openMap(page);
    const pad = await askForPad(page);
    for (const [width, height, tilt] of [
        [1280, 800],
        [390, 844],
        [320, 591],
        [320, 590],
        [320, 568],
        [320, 256],
        [320, 568, true],
        [320, 256, true],
    ] as const) {
        await page.setViewportSize({ width, height });
        if (tilt && !(await page.getByTestId('map-tilt-up').count())) {
            await page.getByTestId('map-3d').click();
            await expect(page.getByTestId('map-tilt-up')).toBeVisible();
        }
        await expect(pad).toBeVisible();
        await expect(chip(page)).toBeVisible();
        // Not one over the other: a press in the middle of each of the buttons, and on the chip, is its own.
        const covered = () =>
            page.evaluate(() =>
                [...document.querySelectorAll('.map-weather, .map-pad button')]
                    .filter((control) => {
                        const { left, top, width, height } = control.getBoundingClientRect();
                        const points = [0.1, 0.5, 0.9].map((part) => [left + part * width, top + height / 2] as const);
                        return points.some(([x, y]) => !control.contains(document.elementFromPoint(x, y)));
                    })
                    .map((control) => control.getAttribute('aria-label')),
            );
        await expect.poll(covered, { message: `${width}x${height}` }).toEqual([]);
        expect((await chip(page).boundingBox())!.height, `${width}x${height}`).toBe(44);
        if (tilt && height === 256) {
            const room = (await chip(page).boundingBox())!;
            const credits = (await page.getByTestId('map-credits-button').boundingBox())!;
            expect(room.y + room.height).toBeLessThanOrEqual(credits.y);
            const icon = (await chip(page).locator('.wx-symbol').boundingBox())!;
            expect(icon.x).toBeGreaterThanOrEqual(room.x);
            expect(icon.x + icon.width).toBeLessThanOrEqual(room.x + room.width);
        }
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/pad-${width}x${height}${tilt ? '-3d' : ''}.png` });
    }
});

// Far out with the finder open, the route paths offer to come in, at the top of the map: the chip's corner is taken.
// A person's zoom cannot leave both standing: there is no chip below zoom 8, and no offer until the scale bar says 20 km
// (about zoom 7.5). A move the map makes by itself looks nowhere new, so the chip stays while the offer comes, as the two
// also meet for as long as a zoom out is under way.
for (const path of ['/kart', '/es/kart']) {
    test(`the chip and the button to come in to the paths stand apart on ${path}`, async ({ page, baseURL }) => {
        test.setTimeout(90_000);
        await weather(page, baseURL!, { stale: true });
        await emptyCatalogue(page);
        // Made-up paths from zoom 6, with no tiles in them: the offer is there as far out as the map may be.
        await page.route('**/api/routes/map**', (route) =>
            new URL(route.request().url()).pathname === '/api/routes/map'
                ? route.fulfill({ json: { tiles: '/api/routes/map/t/{z}/{x}/{y}', minzoom: 6, maxzoom: 12 } })
                : route.fulfill({ status: 204 }),
        );
        await page.setViewportSize({ width: 390, height: 844 });
        // Not `openMap`: the finder on a phone stands over the Record button.
        await page.goto(`${path}#find`);
        await liveMapReady(page);
        await expect(chip(page)).toBeVisible();
        await jumpTo(page, { lat: HERE.latitude, lon: HERE.longitude }, 7);
        await expect(page.getByTestId('map-scale')).toHaveText('20 km');
        const offer = page.getByTestId('route-zoom-in');
        // Not the phone on its side, where the finder leaves no room for the chip at all.
        for (const [width, height] of WIDTHS.filter(([, high]) => high > 510)) {
            await page.setViewportSize({ width, height });
            await expect(offer).toBeVisible();
            await expect(chip(page)).toBeVisible();
            await expect.poll(() => inTheWay(page), { message: `${width}x${height}` }).toEqual([]);
            // Inside the map, and over none of the tools.
            const [map, at] = [(await page.locator('.map-terrain').boundingBox())!, (await offer.boundingBox())!];
            expect(at.y + at.height, `${width}x${height}`).toBeLessThanOrEqual(map.y + map.height);
            const covered = await offer.evaluate((button) => {
                const box = button.getBoundingClientRect();
                const on = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
                return !button.contains(on);
            });
            expect(covered, `${width}x${height}`).toBe(false);
            if (SHOTS) await page.screenshot({ path: `${SHOTS}/offer-${width}-${path === '/kart' ? 'nb' : 'es'}.png` });
        }
    });
}

// A view link is somewhere to look, on a map that starts at one and on an open map it is followed on.
test('asks about the place a view link opens, not the start view or the position', async ({ page, baseURL }) => {
    const net = await weather(page, baseURL!);
    const asked = () => net.asked.map((request) => new URL(request.url()).search);
    await openMap(page, '/kart#12/62.1/9.2');
    await expect.poll(asked).toEqual(['?lat=62.10&lon=9.20']);
    await page.evaluate(() => (location.hash = '#12/61.9/9.4'));
    await expect.poll(asked).toEqual(['?lat=62.10&lon=9.20', '?lat=61.90&lon=9.40']);
    expect(net.foreign).toEqual([]);
});

// "Share this view" is one tool more and a toast: both stay apart from the chip.
for (const [width, height] of [
    [390, 844],
    [1440, 900],
] as const) {
    test(`the chip stands apart from the Share tool and its toast at ${width} px`, async ({ page, baseURL }) => {
        await weather(page, baseURL!, { stale: true });
        await page.setViewportSize({ width, height });
        await openMap(page);
        await expect(chip(page)).toBeVisible();
        await page.getByTestId('map-view-share').click();
        await expect(page.getByTestId('map-toast')).toBeVisible();
        await expect.poll(() => inTheWay(page)).toEqual([]);
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/share-${width}.png` });
    });
}

/** The panel's title and the start of its credit, in the four languages. */
const LANGUAGES = [
    ['/kart', 'Værvarsel', 'Data fra MET Norway'],
    ['/nn/kart', 'Vêrvarsel', 'Data frå MET Norway'],
    ['/en/kart', 'Weather forecast', 'Data from MET Norway'],
    ['/es/kart', 'Pronóstico del tiempo', 'Datos de MET Norway'],
] as const;

const box = (page: Page) => page.getByTestId('map-weather-box');
const drawing = (page: Page) => page.getByTestId('map-weather-hours');
const title = (page: Page) => page.getByTestId('map-weather-title');

/** The focus is on today's tab, or on the close button where a `low` window has the days further down than can be seen. */
async function openPanel(page: Page, { low = false } = {}) {
    await chip(page).click();
    const focused = low ? page.getByTestId('map-weather-close') : box(page).getByRole('tab').first();
    await expect(focused).toBeFocused();
    await expect(focused).toBeInViewport();
}

for (const [path, name, credit] of LANGUAGES) {
    test(`${path}: a press on the chip opens the panel, which asks for no weather of its own`, async ({
        page,
        baseURL,
    }) => {
        const net = await weather(page, baseURL!, { full: true });
        await openMap(page, path);
        await expect(chip(page)).toBeVisible();
        expect(net.texts.filter((url) => url.includes('box'))).toEqual([]);

        await openPanel(page);
        await expect(page.getByRole('dialog', { name })).toBeVisible();
        await expect(box(page).getByRole('link', { name: credit })).toHaveAttribute('href', 'https://www.met.no/en');
        await expect(box(page).getByRole('tab')).toHaveCount(7);
        await expect(drawing(page)).toHaveRole('slider');
        // Nothing of the panel is a text's key, which a missing translation would be.
        expect(await box(page).innerText()).not.toContain('weather.');
        expect(net.texts.filter((url) => url.includes('box'))).toHaveLength(1);
        expect(net.asked).toHaveLength(1);
        expect(net.foreign).toEqual([]);
    });
}

test('closes by Escape and by its button, with the focus back on the chip, and opens on today again', async ({
    page,
    baseURL,
}) => {
    const net = await weather(page, baseURL!, { full: true });
    await openMap(page);
    await expect(chip(page)).toBeVisible();
    const ways = [() => page.keyboard.press('Escape'), () => box(page).getByRole('button', { name: 'Lukk' }).click()];
    for (const close of ways) {
        await openPanel(page);
        await expect(chip(page)).toHaveCount(0);
        await expect(title(page)).toHaveText('I dag');
        await box(page).getByRole('tab').nth(3).click();
        await expect(title(page)).not.toHaveText('I dag');
        await close();
        await expect(box(page)).toHaveCount(0);
        await expect(chip(page)).toBeFocused();
    }
    expect(net.asked).toHaveLength(1);
});

/** The radar's two hours (R46): one request of its own beside the forecast, as private, and said on the chip and below. */
test('closes by a click beside it, on the map or on a control, and not by dragging the map', async ({
    page,
    baseURL,
}) => {
    await weather(page, baseURL!, { full: true });
    await page.setViewportSize({ width: 1280, height: 800 });
    await openMap(page);
    await openPanel(page);
    await box(page).getByRole('tab').nth(2).click();
    await drag(page, 0.6);
    await page.mouse.wheel(0, -100);
    await page.waitForTimeout(400);
    await expect(box(page)).toBeVisible();

    await page.mouse.click(900, 600);
    await expect(box(page)).toHaveCount(0);
    await expect(chip(page)).toBeVisible();
    await expect(page.locator('.maplibregl-canvas')).toBeFocused();

    // The control has its own work done by the same click.
    await openPanel(page);
    await page.getByTestId('map-layers').click();
    await expect(page.getByTestId('map-layers-menu')).toBeVisible();
    await expect(box(page)).toHaveCount(0);
});

test('asks our server for the rain of the same cell, and says when it comes', async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: 'turlink-probe', value: '1', url: baseURL! }]);
    const net = await weather(page, baseURL!, { full: true, rain: () => nowcast({ dry: 6 }) });
    await openMap(page);
    await expect(chip(page)).toHaveAccessibleName(/^Været her: −?\d+° Nedbør om ca\. (25|30) min\. /);
    const sent = net.rainAsked[0]!;
    expect(new URL(sent.url()).search).toBe('?lat=61.64&lon=8.31');
    const headers = await sent.allHeaders();
    expect(headers.cookie).toBeUndefined();
    expect(headers.referer).toBeUndefined();

    await openPanel(page);
    await expect(page.getByTestId('map-weather-nowcast-words')).toHaveText(
        /^Opphold i omtrent (25|30) minutter, deretter nedbør$/,
    );
    await expect(box(page).locator('.wx-nowcast-bar span')).not.toHaveCount(0);
    expect(net.rainAsked).toHaveLength(1);
    expect(net.asked).toHaveLength(1);
    expect(net.foreign).toEqual([]);
});

/** The chip's sentence is whole, on two lines at most within its 44 px. */
const sentence = (page: Page) =>
    chip(page)
        .locator('.map-weather-next')
        .evaluate((part) => ({
            cut: part.scrollWidth > part.clientWidth + 1,
            fits: part.getBoundingClientRect().height <= 34,
        }));

for (const [path] of LANGUAGES) {
    test(`${path}: the longest sentence fits the chip on a 320 px phone, clear of the tools`, async ({
        page,
        baseURL,
    }) => {
        // An old forecast too, so that "from 02:58" stands beside it.
        await weather(page, baseURL!, { stale: true, rain: () => nowcast() });
        await page.setViewportSize({ width: 320, height: 568 });
        await openMap(page, path);
        await expect(chip(page).locator('.map-weather-next')).toContainText('100 min');
        await expect.poll(() => inTheWay(page)).toEqual([]);
        expect(await sentence(page)).toEqual({ cut: false, fits: true });
        expect((await chip(page).boundingBox())!.height).toBe(44);
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/rain-320-${path.split('/')[1]}.png` });
    });
}

for (const [width, height] of [
    [320, 568],
    [390, 844],
    [1440, 900],
] as const) {
    test(`${width}x${height}: nothing in the panel moves as the radar's answer comes`, async ({ page, baseURL }) => {
        let answer!: () => void;
        const held = new Promise<void>((resolve) => (answer = resolve));
        await weather(page, baseURL!, { full: true, rain: () => held.then(() => nowcast()) });
        await page.setViewportSize({ width, height });
        await openMap(page);
        await openPanel(page);
        const words = page.getByTestId('map-weather-nowcast-words');
        await expect(words).toHaveText('');
        const at = async () => {
            const [panel, days] = [await edges(page, '.wx-panel'), await edges(page, '.wx-days')];
            return [panel.top, panel.bottom, days.top];
        };
        // Once it has come to rest, from the foot of a phone's screen.
        await expect.poll(async () => (await box(page).evaluate((panel) => panel.getAnimations())).length).toBe(0);
        await page.waitForTimeout(500);
        const before = await at();
        answer();
        await expect(words).toContainText('Opphold i omtrent 100 minutter');
        await expect(box(page).locator('.wx-nowcast-plot')).toBeVisible();
        await page.waitForTimeout(500);
        expect(await at()).toEqual(before);
    });
}

// Before you go (R46): the one place asked about that the map need not look at, here the start of an outing 1.4 km off.
for (const [width, height] of [
    [320, 568],
    [1440, 900],
] as const) {
    test(`${width}x${height}: a previewed outing says to wait for dry weather at its start`, async ({
        page,
        baseURL,
    }) => {
        const net = await weather(page, baseURL!, { rain: stopping });
        await outings(page);
        await page.setViewportSize({ width, height });
        // By the bar's button: a phone's finder leaves too little map for `openMap` to be asked of `#find`.
        await openMap(page);
        await page.getByTestId('map-find').click();
        const atStart = () => net.rainAsked.filter((sent) => sent.url().endsWith('?lat=61.65&lon=8.29'));
        await expect(page.getByTestId(`route-row-${uuid(THROUGH.n)}`)).toBeVisible();
        expect(atStart()).toEqual([]);
        await page.getByTestId(`route-row-${uuid(THROUGH.n)}`).click();
        const wait = page.getByTestId('route-preview-wait');
        await expect(wait).toHaveText(/^Vent ca\. (15|20) minutter, så starter du i oppholdsvær\.$/);
        expect(atStart()).toHaveLength(1);
        const headers = await atStart()[0]!.allHeaders();
        expect(headers.cookie).toBeUndefined();
        expect(headers.referer).toBeUndefined();
        await page.getByTestId('route-follow').scrollIntoViewIfNeeded();
        await expect(wait).toBeInViewport();
        if (SHOTS) {
            await page.waitForTimeout(600);
            await page.screenshot({ path: `${SHOTS}/wait-${width}.png` });
        }
        // With the list already alongside the preview, Escape steps back and X closes both.
        if (width === 1440) await page.keyboard.press('Escape');
        else await page.getByTestId('route-back').click();
        await expect(wait).toHaveCount(0);
        await expect(page.getByTestId(`route-row-${uuid(THROUGH.n)}`)).toBeVisible();
        expect(net.foreign).toEqual([]);
    });
}

/**
 * A press and a drag across the map, to another cell. It must end on the bare map too: one released over something that lies
 * on the map is not ended by MapLibre, and the map does not come to rest.
 */
async function drag(page: Page, to = 0.2) {
    const { width, height } = page.viewportSize()!;
    await page.mouse.move(width * 0.8, height / 2);
    await page.mouse.down();
    await page.mouse.move(width * to, height / 2, { steps: 10 });
    await page.mouse.up();
}

const edges = async (page: Page, selector: string) => {
    const at = (await page.locator(selector).first().boundingBox())!;
    return { left: at.x, top: at.y, right: at.x + at.width, bottom: at.y + at.height };
};

test('from 744 px the pane stands on the map beside the finder, and follows the map with its day', async ({
    page,
    baseURL,
}) => {
    const net = await weather(page, baseURL!, { full: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await openMap(page);
    await page.getByTestId('map-find').click();
    await expect(page.getByTestId('map-finder')).toBeVisible();
    await openPanel(page);
    await expect(page.getByTestId('map-finder')).toBeVisible();
    // 12 px from the top left of the map, which is beside the finder's column.
    await expect
        .poll(async () => {
            const [map, pane] = [await edges(page, '.map-terrain'), await edges(page, '.wx-panel')];
            return [pane.left - map.left, pane.top - map.top, pane.right - pane.left];
        })
        .toEqual([12, 12, 420]);

    await box(page).getByRole('tab').nth(2).click();
    // The map beside it is still the map. The drag ends short of the pane, which reaches to 824 px.
    await drag(page, 0.6);
    await expect.poll(() => net.asked.length).toBe(2);
    await expect(box(page).getByRole('tab').nth(2)).toHaveAttribute('aria-selected', 'true');

    // Escape with the focus on the map closes the panel, and the finder waits for the next one.
    await page.locator('.maplibregl-canvas').focus();
    await page.keyboard.press('Escape');
    await expect(box(page)).toHaveCount(0);
    await expect(chip(page)).toBeFocused();
    await expect(page.getByTestId('map-finder')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('map-finder')).toBeHidden();
});

test('is closed where the map is moved to a place with no weather, and leaves the focus on the map', async ({
    page,
    baseURL,
}) => {
    await weather(page, baseURL!, { full: true });
    await openMap(page);
    await openPanel(page);
    const map = page.locator('.maplibregl-canvas');
    await map.focus();
    // Zoomed out past where there is a "here".
    await expect(async () => {
        await map.press('-');
        await expect(box(page)).toHaveCount(0, { timeout: 500 });
    }).toPass({ timeout: 30_000 });
    await expect(chip(page)).toHaveCount(0);
    await expect(map).toBeFocused();
});

test.describe('a phone: a sheet at the foot of the screen, in the finder’s place', () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

    /** The tools, the scale and the credits stand on the map, under the navbar and above the sheet, and take a press. */
    const controlsOverSheet = (page: Page) =>
        page.evaluate(() => {
            const top = document.querySelector('.wx-panel')!.getBoundingClientRect().top;
            const head = document.querySelector('.map-header')!.getBoundingClientRect().bottom;
            const problems: string[] = [];
            for (const part of document.querySelectorAll<HTMLElement>(
                '.map-tools button, .map-credits-button, .map-scale > *',
            )) {
                const at = part.getBoundingClientRect();
                if (!at.width) continue;
                const name = part.dataset.testid ?? part.className.toString();
                if (at.top < head - 0.5 || at.bottom > top + 0.5) problems.push(`${name} is not on the map`);
                const on = document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2);
                if (part.tagName === 'BUTTON' && !part.contains(on)) problems.push(`${name} is covered`);
            }
            return problems;
        });

    for (const [width, height] of [
        [390, 844],
        [320, 568],
    ] as const) {
        test(`${width}x${height}: edge to edge, the bar out, the map and its controls above`, async ({
            page,
            baseURL,
        }) => {
            await weather(page, baseURL!, { full: true });
            await page.setViewportSize({ width, height });
            await openMap(page);
            await openPanel(page);
            await expect(chip(page)).toHaveCount(0);
            await expect(page.locator('.map-bar')).toBeHidden();
            await expect
                .poll(async () => {
                    const [map, sheet] = [await edges(page, '.map-terrain'), await edges(page, '.wx-panel')];
                    return [sheet.left, sheet.right, sheet.bottom, sheet.top - map.bottom];
                })
                .toEqual([0, width, height, 0]);
            await expect.poll(() => controlsOverSheet(page)).toEqual([]);

            await box(page).getByRole('button', { name: 'Lukk' }).click();
            await expect(box(page)).toHaveCount(0);
            await expect(chip(page)).toBeFocused();
            await expect(page.locator('.map-bar')).toBeVisible();
            await expect.poll(async () => (await edges(page, '.map-terrain')).bottom).toBe(height - 64);
        });
    }

    test('goes down again with a tap on the map', async ({ page, baseURL }) => {
        await weather(page, baseURL!, { full: true });
        await openMap(page);
        await chip(page).tap();
        await expect(box(page).getByRole('tab').first()).toBeFocused();
        await box(page).getByRole('tab').nth(2).tap();
        await expect(box(page)).toBeVisible();
        await page.touchscreen.tap(150, 200);
        await expect(box(page)).toHaveCount(0);
        await expect(chip(page)).toBeVisible();
    });

    test('stands over the bar of a recorded walk, which stays', async ({ page, baseURL }) => {
        await weather(page, baseURL!, { full: true });
        await openMap(page);
        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        await openPanel(page);
        await expect(page.getByTestId('map-pause')).toBeVisible();
        await expect
            .poll(async () => (await edges(page, '.wx-panel')).bottom - (await edges(page, '.map-bar')).top)
            .toBe(0);
        await expect.poll(() => controlsOverSheet(page)).toEqual([]);
        // One press on the bar does its own work, and closes the sheet as any press outside it.
        await page.getByTestId('map-pause').click();
        await expect(page.getByTestId('map-pause')).toHaveAttribute('data-state', 'paused');
        await expect(box(page)).toHaveCount(0);
    });

    test('is one at a time with the finder: opening either closes the other', async ({ page, baseURL }) => {
        await weather(page, baseURL!, { full: true });
        await openMap(page);
        await page.getByTestId('map-find').click();
        await expect(page.getByTestId('map-finder')).toBeVisible();

        await openPanel(page);
        await expect(page.getByTestId('map-finder')).toHaveCount(0);
        // Still on today's tab when the finder has gone.
        await expect(box(page).getByRole('tab').first()).toBeFocused();

        await page.evaluate(() => (location.hash = 'find'));
        await expect(page.getByTestId('map-finder')).toBeVisible();
        await expect(box(page)).toHaveCount(0);
        await expect
            .poll(async () => (await edges(page, '.map-finder')).top - (await edges(page, '.map-terrain')).bottom)
            .toBe(0);
    });

    // Spanish has the longest days and words: "Domingo de 12 a 18" once made the title row, and so the sheet, higher.
    test('is as high on every day and hour, and for a longer answer, so that the map stays', async ({
        page,
        baseURL,
    }) => {
        await weather(page, baseURL!, { full: true });
        await openMap(page, '/es/kart');
        await openPanel(page);
        const sizes = () =>
            page.evaluate(() => [
                document.querySelector('.map-terrain')!.getBoundingClientRect().height,
                document.querySelector('.wx-room')!.scrollHeight,
            ]);
        await expect.poll(async () => (await sizes())[0]).toBeLessThan(400);
        const opened = await sizes();
        for (let day = 0; day < 7; day++) {
            await box(page).getByRole('tab').nth(day).click();
            expect(await sizes(), `day ${day}`).toEqual(opened);
            await drawing(page).focus();
            for (let hour = 0; hour < 12; hour++) {
                await page.keyboard.press('ArrowRight');
                expect(await sizes(), `day ${day} hour ${hour}`).toEqual(opened);
            }
        }

        // A newer answer, for where a drag of the map above the sheet goes, with a name that takes more lines.
        const name = 'Gjendesheim turisthytte ved Gjendevatnet i Jotunheimen';
        await page.route(
            (url) => url.pathname === '/api/weather',
            (route) => route.fulfill({ json: { ...week(), place: { name, name_en: name } } }),
        );
        await page.mouse.move(300, 150);
        await page.mouse.down();
        await page.mouse.move(60, 150, { steps: 10 });
        await page.mouse.up();
        await expect(page.getByTestId('map-weather-place')).toContainText(name);
        expect((await sizes())[0]).toBe(opened[0]);
    });
});

/** A phone on its side beside the finder's column is a wide window whose panel has little room. */
test('beside the finder a low window draws the day under now, the full width of the panel', async ({
    page,
    baseURL,
}) => {
    await weather(page, baseURL!, { full: true });
    await page.setViewportSize({ width: 844, height: 390 });
    await openMap(page);
    await page.getByTestId('map-find').click();
    await expect(page.getByTestId('map-finder')).toBeVisible();
    await openPanel(page);
    await expect.poll(async () => (await drawing(page).boundingBox())!.width).toBeGreaterThan(300);
});

test.describe('Escape in the finder', () => {
    test('closes the forecast first, and takes the finder’s step with the next press', async ({ page, baseURL }) => {
        await weather(page, baseURL!, { full: true });
        await page.setViewportSize({ width: 1440, height: 900 });
        await openMap(page);
        await page.getByTestId('map-find').click();
        await openPanel(page);
        // The finder's sheet of activities is a step of its own. With the keyboard: a click outside the forecast closes it.
        await page.getByTestId('route-activities').press('Enter');
        await expect(page.getByTestId('route-chips')).toBeVisible();
        await expect(box(page)).toBeVisible();

        await page.keyboard.press('Escape');
        await expect(box(page)).toHaveCount(0);
        await expect(page.getByTestId('route-chips')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('route-chips')).toHaveCount(0);
        await expect(page.getByTestId('map-finder')).toBeVisible();
    });
});

// The weather is the lowest thing on the map (`weather.css`): what a person opened, or must act on, takes its press.
test.describe('the lowest thing on the map', () => {
    /** Whether a press at the middle of the part reaches it. */
    const reached = (page: Page, testid: string) =>
        page.getByTestId(testid).evaluate((part) => {
            const at = part.getBoundingClientRect();
            return part.contains(document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2));
        });
    const takes = async (page: Page, ...testids: string[]) => {
        for (const testid of testids)
            await expect.poll(() => reached(page, testid), { message: `${testid} is covered` }).toBe(true);
    };

    /** Follows the stand-in catalogue's round from the finder, on a window with room for both, and closes the finder. */
    async function followRound(page: Page) {
        await outings(page);
        await page.setViewportSize({ width: 1440, height: 900 });
        await openMap(page, '/kart#find');
        await page.getByTestId(`route-row-${uuid(ROUND.n)}`).click();
        await page.getByTestId('route-follow').click();
        await expect(page.getByTestId('map-pair')).toBeVisible();
        const close = page.getByTestId('map-finder-close');
        while (await close.isVisible()) {
            await close.click();
            await page.waitForTimeout(300);
        }
    }

    /** Which of the chip and the layers menu takes a press where the two meet. */
    const onTop = (page: Page) =>
        page.evaluate(() => {
            const [chip, menu] = ['map-weather', 'map-layers-menu'].map((id) =>
                document.querySelector(`[data-testid="${id}"]`)!,
            );
            const [a, b] = [chip!.getBoundingClientRect(), menu!.getBoundingClientRect()];
            const [left, right] = [Math.max(a.left, b.left), Math.min(a.right, b.right)];
            const [top, bottom] = [Math.max(a.top, b.top), Math.min(a.bottom, b.bottom)];
            if (left >= right || top >= bottom) return 'they do not meet';
            return menu!.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)) ? 'menu' : 'chip';
        });

    for (const followed of [false, true]) {
        const route = followed ? ', a route followed' : '';
        for (const [width, height, finder] of [
            [320, 568, false],
            [750, 340, true],
        ] as const) {
            test(`${width}x${height}${route}: the layers menu lies over the chip`, async ({ page, baseURL }) => {
                await withoutForecast(page.context());
                await weather(page, baseURL!, { full: true });
                if (followed) await followRound(page);
                else await openMap(page);
                await page.setViewportSize({ width, height });
                if (finder && followed) {
                    await openHalf(page, 'route');
                    await page.getByTestId('map-follow-about').click();
                    await expect(page.getByTestId('route-open')).toBeVisible();
                } else if (finder) await openFinder(page);
                await expect(chip(page)).toBeVisible();
                await page.getByTestId('map-layers').click();
                await expect.poll(() => onTop(page)).toBe('menu');
                await takes(page, 'map-layer-outdoor');
            });
        }
    }

    // A phone, with three tools and the group with Fit, and a narrow window with a mouse, which has the zoom buttons too.
    for (const touch of [true, false]) {
        test.describe(touch ? 'a finger' : 'a mouse', () => {
            test.use({ hasTouch: touch, isMobile: touch });
            test('375x667, a route followed: the tools and the bar are clear of the sheet', async ({
                page,
                baseURL,
            }) => {
                await weather(page, baseURL!, { full: true });
                await followRound(page);
                await page.setViewportSize({ width: 375, height: 667 });
                await openPanel(page);
                await takes(page, 'map-layers', 'map-locate', 'map-menu', 'map-weather-close', 'map-pair-route');
                // The navbar is away, and the map has its place.
                expect((await edges(page, '.map-terrain')).top).toBe(0);
                await expect
                    .poll(
                        async () =>
                            (await edges(page, '.wx-panel')).top - (await edges(page, '.map-tools-wrap')).bottom,
                    )
                    .toBeGreaterThanOrEqual(0);
            });
        });
    }

    test('667x375, a route followed: the sheet keeps its close button under the tools', async ({ page, baseURL }) => {
        await weather(page, baseURL!, { full: true });
        await followRound(page);
        await page.setViewportSize({ width: 667, height: 375 });
        await openPanel(page, { low: true });
        await takes(page, 'map-weather-close', 'map-pair-route');
    });

    test('667x375, a recorded walk: the map keeps its strip above the sheet', async ({ page, baseURL }) => {
        await weather(page, baseURL!, { full: true });
        await page.setViewportSize({ width: 667, height: 375 });
        await openMap(page);
        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        await openPanel(page, { low: true });
        await expect
            .poll(async () => {
                const map = await edges(page, '.map-terrain');
                return map.bottom - map.top;
            })
            .toBeGreaterThanOrEqual(55);
        await takes(page, 'map-credits-button', 'map-pause', 'map-weather-close');
    });

    test('844x390, off the route: the bar can be pressed beside the pane, whose foot is whole, and opening a half closes it', async ({
        page,
        context,
        baseURL,
    }) => {
        await weather(page, baseURL!, { full: true });
        await followRound(page);
        await page.setViewportSize({ width: 844, height: 390 });
        // Two fixes far off the line.
        for (const east of [0.01, 0.0101]) {
            await context.setGeolocation({ latitude: HERE.latitude, longitude: HERE.longitude + east, accuracy: 8 });
            await page.waitForTimeout(400);
        }
        await expect(page.getByTestId('map-follow-state')).toHaveText(/til ruten$/);
        await openPanel(page, { low: true });
        await takes(page, 'map-pair-route', 'map-weather-close');
        await page.locator('.wx-room').evaluate((room) => room.scrollTo(0, room.scrollHeight));
        const [pane, foot] = [await edges(page, '.wx-panel'), await edges(page, '.wx-foot')];
        expect(foot.bottom).toBeLessThanOrEqual(pane.bottom);
        await openHalf(page, 'route');
        await expect(box(page)).toHaveCount(0);
        await page.getByTestId('map-follow-stop').scrollIntoViewIfNeeded();
        await takes(page, 'map-follow-stop');
    });
});

// One height for the title row, also where the screen is low and a long date meets long words.
for (const [width, height] of [
    [320, 568],
    [390, 844],
] as const) {
    test(`${width}x${height}: the title row is one height, with nothing cut, on every day and hour`, async ({
        page,
        baseURL,
    }) => {
        await weather(page, baseURL!, { full: true });
        // A week with a Wednesday the 29th of September, the longest date Spanish has here, under the longest words.
        const now = Date.parse('2027-09-27T08:00:00Z');
        await page.clock.setFixedTime(now);
        await page.route(
            (url) => url.pathname === '/api/weather',
            (route) => route.fulfill({ json: week({ now, symbols: ['heavyrainshowersandthunder_day'] }) }),
        );
        await page.setViewportSize({ width, height });
        await openMap(page, '/es/kart');
        await openPanel(page);
        const row = () =>
            title(page).evaluate((name) => {
                const line = name.parentElement!;
                const cut = [...line.children].filter((part) => part.scrollHeight > part.clientHeight + 1);
                return [line.getBoundingClientRect().height, ...cut.map((part) => part.textContent)];
            });
        for (let day = 0; day < 7; day++) {
            await box(page).getByRole('tab').nth(day).click();
            expect(await row(), `day ${day}`).toEqual([44]);
            await drawing(page).focus();
            for (let hour = 0; hour < 12; hour++) {
                await page.keyboard.press('ArrowRight');
                expect(await row(), `day ${day} hour ${hour}`).toEqual([44]);
            }
        }
    });
}

// The panel's shortcut to Yr (R46). It is never pressed, and nothing is asked of Yr
// (`weather` refuses every other origin, and the list of them is read).
test('links to Yr by the cell our server was asked for, beside the close button', async ({ page, baseURL }) => {
    const { asked, foreign } = await weather(page, baseURL!, { full: true });
    await page.setViewportSize({ width: 320, height: 568 });
    for (const [path, said, address] of [
        ['/kart', 'Åpne i Yr', 'nb/v%C3%A6rvarsel/daglig-tabell'],
        ['/nn/kart', 'Opne i Yr', 'nn/v%C3%AArvarsel/dagleg-tabell'],
        ['/en/kart', 'Open in Yr', 'en/forecast/daily-table'],
        ['/es/kart', 'Abrir en Yr', 'en/forecast/daily-table'],
    ] as const) {
        await openMap(page, path);
        await openPanel(page);
        const link = page.getByTestId('map-weather-yr');
        await expect(link).toHaveText('Yr');
        await expect(link).toHaveAccessibleName(said);
        await expect(link).toHaveAttribute('title', said);
        await expect(link).toHaveAttribute('href', `https://www.yr.no/${address}/61.64,8.31`);
        await expect(link).toHaveAttribute('target', '_blank');
        await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
        // The shortcut sits clear of the words. MET's credit and the timestamp still fit on one line.
        expect(
            await link.evaluate((yr) => {
                const panel = yr.closest('.wx-panel')!;
                const own = yr.getBoundingClientRect();
                const close = panel.querySelector('.wx-close')!.getBoundingClientRect();
                const words = panel.querySelector('.wx-now > div')!.getBoundingClientRect();
                const foot = panel.querySelector('.wx-foot')!;
                const credit = foot.querySelector('a')!.getBoundingClientRect();
                const time = foot.lastElementChild!.getBoundingClientRect();
                return {
                    clear: words.right <= own.left || words.top >= own.bottom,
                    beside: close.top === own.top && own.right <= close.left,
                    pressed: own.width >= 44 && own.height >= 44 && credit.height >= 44,
                    row: credit.right < time.left && time.top < credit.bottom,
                    over: foot.scrollWidth - foot.clientWidth,
                };
            }),
            path,
        ).toEqual({ clear: true, beside: true, pressed: true, row: true, over: 0 });
        await page.getByTestId('map-weather-close').click();
    }
    expect(foreign).toEqual([]);
    expect(asked.every((request) => new URL(request.url()).search === '?lat=61.64&lon=8.31')).toBe(true);
});

test('the title row grows with a larger default font, and its letters keep their room', async ({ page, baseURL }) => {
    await weather(page, baseURL!, { full: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await openMap(page);
    // The person's own default font size, as the root has it.
    await page.addStyleTag({ content: 'html { font-size: 20px }' });
    await openPanel(page);
    await expect
        .poll(() =>
            title(page).evaluate((name) => {
                const line = name.parentElement!;
                return {
                    row: line.getBoundingClientRect().height,
                    tight: [...line.children].filter((part) => {
                        const { fontSize, lineHeight } = getComputedStyle(part);
                        return parseFloat(lineHeight) < 1.2 * parseFloat(fontSize);
                    }).length,
                };
            }),
        )
        .toEqual({ row: 55, tight: 0 });
});

test('reads the days with the arrow keys and an hour under the pointer', async ({ page, baseURL }) => {
    await weather(page, baseURL!, { full: true });
    await openMap(page);
    await openPanel(page);

    await page.keyboard.press('ArrowRight');
    await expect(box(page).getByRole('tab').nth(1)).toBeFocused();
    await expect(box(page).getByRole('tab').nth(1)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Home');
    await expect(box(page).getByRole('tab').first()).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(drawing(page)).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(title(page)).toHaveText(/^I dag kl\. \d\d$/);
    await expect(drawing(page)).toHaveAttribute('aria-valuetext', /^I dag kl\. \d\d: .*Nedbør .*Vind /);

    await page.keyboard.press('Shift+Tab');
    await box(page).getByRole('tab').nth(1).click();
    const whole = (await title(page).textContent())!;
    await drawing(page).hover({ position: { x: 200, y: 100 } });
    await expect(title(page)).toHaveText(/ kl\. \d\d$/);
    await expect(box(page).locator('.wx-band')).toBeVisible();
    await box(page).getByRole('link', { name: 'Data fra MET Norway' }).hover();
    await expect(title(page)).toHaveText(whole);
});

test('can be read by a screen reader, with targets and contrast, in both themes', async ({ page, baseURL }) => {
    await weather(page, baseURL!, { full: true, rain: () => nowcast({ dry: 6 }) });
    await openMap(page);
    await expect(chip(page).locator('.map-weather-next')).toBeVisible();
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(await axeViolations(page, '.map-weather'), theme).toEqual([]);
        expect(await lowContrast(page, '.map-weather'), theme).toEqual([]);
    }
    await openPanel(page);
    const panel = '[data-testid="map-weather-box"]';
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        for (const target of await box(page).locator('button, a').all()) {
            const at = (await target.boundingBox())!;
            expect(Math.min(at.width, at.height), `${theme}: ${await target.innerText()}`).toBeGreaterThanOrEqual(44);
        }
        expect(await axeViolations(page, panel), theme).toEqual([]);
        expect(await lowContrast(page, panel), theme).toEqual([]);
    }
});

test('the map with the forecast open is judged as the rest of the site is: the keyboard, the names, the contrast', async ({
    page,
    baseURL,
}) => {
    await weather(page, baseURL!, { full: true, rain: () => nowcast({ dry: 6 }) });
    await openMap(page);
    await expect(chip(page).locator('.map-weather-next')).toBeVisible();
    await openPanel(page);
    await judge(page, 'the forecast', { fewest: 10 });
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(await faintControls(page, '.wx-panel'), theme).toEqual([]);
    }
});

test('large text makes the chip higher, and nothing of it is outside it', async ({ page, baseURL }) => {
    await weather(page, baseURL!, { rain: nowcast });
    await page.setViewportSize({ width: 320, height: 640 });
    await openMap(page);
    await expect(chip(page).locator('.map-weather-next')).toBeVisible();
    await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
    await expect.poll(async () => (await chip(page).boundingBox())!.height).toBeGreaterThan(44);
    const outside = await chip(page).evaluate((chip) => {
        const own = chip.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(chip);
        return [...range.getClientRects()].filter((line) => line.top < own.top - 1 || line.bottom > own.bottom + 1)
            .length;
    });
    expect(outside).toBe(0);
    await expect.poll(() => inTheWay(page)).toEqual([]);
});

test('a mouse on a symbol, an arrow or a time of the sun is told what it means', async ({ page, baseURL }) => {
    await weather(page, baseURL!, { full: true });
    await openMap(page);
    /** The tooltip where a mouse rests in the middle of each part, and near the corner of a symbol, beside its shapes. */
    const told = (selector: string, corner = false) =>
        page.locator(selector).evaluateAll(
            (parts, corner) =>
                parts.map((part) => {
                    const { left, top, width, height } = part.getBoundingClientRect();
                    const share = corner ? 0.03 : 0.5;
                    let under = document.elementFromPoint(left + width * share, top + height * share);
                    for (; under; under = under.parentElement) {
                        const said = under.getAttribute('title') ?? under.querySelector(':scope > title')?.textContent;
                        if (said) return said;
                    }
                    return null;
                }),
            corner,
        );
    await expect(chip(page)).toBeVisible();
    expect(await told('.map-weather .wx-symbol')).toEqual(['Delvis skyet']);
    await openPanel(page);
    for (const corner of [false, true]) {
        expect(await told('.wx-now > .wx-symbol', corner)).toEqual(['Delvis skyet']);
        const days = await told('.wx-days .wx-symbol', corner);
        expect(days).toHaveLength(7);
        expect(days.slice(0, 3)).toEqual(['Delvis skyet', 'Regn', 'Lett snø']);
        expect(new Set(await told('.wx-sky .wx-symbol', corner))).not.toContain(null);
    }
    for (const arrow of await told('.wx-winds svg')) expect(arrow).toMatch(/^Vind fra (nord|sør|øst|vest)/);
    expect(await told('.wx-suntime svg')).toEqual([
        expect.stringMatching(/^Sola opp \d\d:\d\d$/),
        expect.stringMatching(/^Sola ned \d\d:\d\d$/),
    ]);
});

/** What does not fit: marks that run into each other or out of the panel, and a day too narrow to hit. */
const crowded = (page: Page) =>
    box(page).evaluate((root) => {
        const problems: string[] = [];
        const room = root.querySelector('.wx-room')!;
        if (room.scrollWidth > room.clientWidth) problems.push('the panel scrolls sideways');
        const own = root.getBoundingClientRect();
        for (const element of root.querySelectorAll('.wx-at, h2, p, a, span, strong, button')) {
            const at = element.getBoundingClientRect();
            if (at.width && (at.left < own.left - 0.5 || at.right > own.right + 0.5))
                problems.push(`out of the panel: ${element.textContent!.trim()}`);
        }
        const words = root.querySelector('.wx-nowcast-words')!;
        // Its room is its least height: taller, and the sheet would move as the sentence came.
        if (words.getBoundingClientRect().height > parseFloat(getComputedStyle(words).minHeight) + 0.5)
            problems.push(`the rain's sentence takes more than its room: ${words.textContent}`);
        for (const row of ['.wx-clock > .wx-at', '.wx-sky > .wx-at', '.wx-winds > .wx-at', '.wx-nowcast-times > *']) {
            const marks = [...root.querySelectorAll(row)].map((mark) => mark.getBoundingClientRect());
            marks.forEach((mark, i) => {
                if (i && mark.left < marks[i - 1]!.right - 0.5) problems.push(`${row}: marks ${i - 1} and ${i} meet`);
            });
        }
        for (const tab of root.querySelectorAll<HTMLElement>('[role="tab"]')) {
            const at = tab.getBoundingClientRect();
            if (at.width < 44 || at.height < 44) problems.push(`a day is ${at.width} by ${at.height}`);
            if (tab.scrollWidth > tab.clientWidth) problems.push(`a day's words: ${tab.textContent!.trim()}`);
        }
        return problems;
    });

for (const theme of ['dark', 'light'] as const) {
    test(`${theme}: the panel fits every width, in every language`, async ({ page, baseURL }) => {
        test.setTimeout(120_000);
        // The longest sentence the radar gives, in every language.
        await weather(page, baseURL!, { full: true, rain: () => nowcast() });
        await page.addInitScript((value) => localStorage.setItem('turlink-theme', value), theme);
        for (const [path] of LANGUAGES) {
            await page.setViewportSize({ width: 390, height: 844 });
            await openMap(page, path);
            await openPanel(page);
            for (const [width, height] of [...WIDTHS, [568, 320]] as const) {
                await page.setViewportSize({ width, height });
                // Today, a day of hours and a day of six hours.
                for (const day of [0, 1, 4]) {
                    await box(page).getByRole('tab').nth(day).click();
                    await expect
                        .poll(() => crowded(page), { message: `${path} ${width}x${height} ${day}` })
                        .toEqual([]);
                }
                const outer = (await box(page).boundingBox())!;
                expect(outer.x).toBeGreaterThanOrEqual(0);
                expect(outer.y).toBeGreaterThanOrEqual(0);
                expect(outer.x + outer.width).toBeLessThanOrEqual(width);
                expect(outer.y + outer.height).toBeLessThanOrEqual(height);
                if (SHOTS && path === '/kart' && [320, 390, 667, 1440].includes(width))
                    await page.screenshot({ path: `${SHOTS}/${theme}-${width}-box.png` });
            }
        }
    });
}

// Opening the finder makes the map smaller, and the map then shifts its middle so that the ground stays where it was: a move
// nobody made. It must not let go of what a change of the zones, or "Remove everything", holds back (R46).
test.describe('a shift made by the layout is not a move', () => {
    // Near the north-east corner of the cell 61.64, 8.31, so that a shift of some hundred metres would leave it.
    const CORNER = { latitude: 61.644, longitude: 8.314, accuracy: 12 };
    test.use({ geolocation: CORNER });
    const HERE_ASKED = '?lat=61.64&lon=8.31';

    test.beforeEach(async ({ page }) => {
        await page.clock.install();
    });

    /** Let the map take its new size, then run the forecast's settling timer between real zone reads. */
    async function rest(page: Page) {
        await page.clock.runFor(750);
        await page.waitForFunction(() => {
            const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
            const map = host[Symbol.for('turlink.live-map')].map;
            const canvas = map.getCanvas();
            const box = map.getContainer();
            return (
                !map.isMoving() && canvas.clientWidth === box.clientWidth && canvas.clientHeight === box.clientHeight
            );
        });
        await page.clock.runFor(750);
    }

    async function openAndCloseFinder(page: Page) {
        await page.getByTestId('map-find').click();
        await expect(page.getByTestId('map-finder')).toBeVisible();
        await rest(page);
        await page.getByTestId('map-finder-close').click();
        await expect(page.getByTestId('map-finder')).toBeHidden();
        await rest(page);
    }

    async function settings(page: Page) {
        await page.getByTestId('map-menu').click();
        await page.getByTestId('map-menu-settings').click();
    }

    const CHANGES = {
        'a zone was made': async (page: Page) => {
            await settings(page);
            await page.getByTestId('map-zone-add').click();
            await page.getByTestId('map-zone-confirm').click();
            await zoneMade(page);
        },
        'everything was removed': async (page: Page) => {
            await settings(page);
            await page.getByTestId('map-remove-all').click();
            await page.getByTestId('map-remove-all-confirm').click();
            await expect(chip(page)).toHaveCount(0);
            await page.keyboard.press('Escape');
        },
    };

    // The forecast's sheet makes the map of a phone smaller as the finder does, and turning the phone changes it again. The
    // chip, away meanwhile, is what asks: none of this may bring a request, near a hidden zone or anywhere.
    for (const zone of [false, true]) {
        for (const width of [390, 1440]) {
            const beside = zone ? ', beside a hidden zone' : '';
            test(`${width} px${beside}: opening, turning and closing the forecast asks nothing`, async ({
                page,
                baseURL,
            }) => {
                test.setTimeout(90_000);
                const net = await weather(page, baseURL!, { full: true });
                const asked = () => net.asked.map((request) => new URL(request.url()).search);
                const size = { width, height: width === 390 ? 844 : 900 };
                await page.setViewportSize(size);
                await openMap(page);
                await expect(chip(page)).toBeVisible();
                await rest(page);
                if (zone) {
                    // A zone to the north, where a shifted middle would go. Five steps of the keys (500 px, 1.1 km) put it where
                    // whatever shift it draws (R20), it reaches that cell and never the walker's own.
                    for (let step = 0; step < 5; step++) {
                        await page.locator('.maplibregl-canvas').press('ArrowUp');
                        await rest(page);
                    }
                    await CHANGES['a zone was made'](page);
                    await page.getByTestId('map-locate').click();
                    await rest(page);
                    await expect(chip(page)).toBeVisible();
                }
                // Without the zone the map does not follow the position, so a middle that a layout shifted would stay.
                const before = asked();
                expect(before.at(-1)).toBe(HERE_ASKED);
                const whole = (await edges(page, '.map-terrain')).bottom;

                const turned = width === 390 ? { width: 844, height: 390 } : { width: 390, height: 844 };
                for (let time = 0; time < 2; time++) {
                    await openPanel(page);
                    await rest(page);
                    // The map under a phone's sheet is the smaller one, so there was a shift to be careful about.
                    if (width === 390) expect((await edges(page, '.map-terrain')).bottom).toBeLessThan(whole - 300);
                    for (const next of [turned, size]) {
                        await page.setViewportSize(next);
                        await rest(page);
                        await expect(box(page)).toBeVisible();
                    }
                    await box(page).getByRole('button', { name: 'Lukk' }).click();
                    await expect(box(page)).toHaveCount(0);
                    await rest(page);
                }
                expect(asked()).toEqual(before);

                // A move the person makes still counts.
                await expect(async () => {
                    await drag(page);
                    await rest(page);
                    expect(asked().length).toBeGreaterThan(before.length);
                }).toPass({ timeout: 15_000 });
                expect(net.foreign).toEqual([]);
            });
        }
    }

    // Right after a change of the zones the cell on screen is held back, and nothing but where the map is looked at keeps the
    // next request from being about a neighbour of it. No locate and no move of the person's between the change and the panel.
    for (const width of [390, 1440]) {
        test(`${width} px: a forecast opened, turned and closed straight after a zone is removed asks nothing`, async ({
            page,
            baseURL,
        }) => {
            test.setTimeout(90_000);
            const net = await weather(page, baseURL!, { full: true });
            const asked = () => net.asked.map((request) => new URL(request.url()).search);
            const size = { width, height: width === 390 ? 844 : 900 };
            await page.setViewportSize(size);
            await openMap(page);
            await expect(chip(page)).toBeVisible();
            await rest(page);
            // A zone to the north, made there, and back by the same steps: no follow, so that a shifted middle would stay.
            const step = async (key: string) => {
                for (let times = 0; times < 5; times++) {
                    await page.locator('.maplibregl-canvas').press(key);
                    await rest(page);
                }
            };
            await step('ArrowUp');
            await CHANGES['a zone was made'](page);
            await step('ArrowDown');
            await expect(chip(page)).toBeVisible();

            await settings(page);
            await page.locator('[data-testid^="map-zone-remove-"]').click();
            await page.getByTestId('map-zone-question-yes').click();
            await expect(page.getByTestId('map-zones').locator('li')).toHaveCount(0);
            await page.keyboard.press('Escape');
            await rest(page);
            const before = asked();
            expect(before.at(-1)).toBe(HERE_ASKED);

            await openPanel(page);
            await rest(page);
            for (const next of [width === 390 ? { width: 844, height: 390 } : { width: 390, height: 844 }, size]) {
                await page.setViewportSize(next);
                await rest(page);
            }
            await box(page).getByRole('button', { name: 'Lukk' }).click();
            await expect(box(page)).toHaveCount(0);
            await rest(page);
            expect(asked()).toEqual(before);
            expect(net.foreign).toEqual([]);
        });
    }

    for (const [change, make] of Object.entries(CHANGES)) {
        for (const width of [390, 1440]) {
            for (const zoom of [14, 12]) {
                test(`${width} px, zoom ${zoom}, after ${change}: the finder asks nothing, a drag does`, async ({
                    page,
                    baseURL,
                }) => {
                    const net = await weather(page, baseURL!);
                    const asked = () => net.asked.map((request) => new URL(request.url()).search);
                    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
                    await openMap(page);
                    await expect(chip(page)).toBeVisible();
                    await rest(page);
                    // Away and back to the position, as anyone's map has moved: then it is at zoom 14 or closer.
                    await drag(page);
                    await rest(page);
                    await page.getByTestId('map-locate').click();
                    await rest(page);
                    expect(asked()).toEqual([HERE_ASKED, expect.not.stringMatching('lon=8.31'), HERE_ASKED]);
                    // The keys zoom about the middle of the map.
                    for (let at = 14; at > zoom; at--) {
                        await page.locator('.maplibregl-canvas').press('-');
                        await rest(page);
                    }
                    await make(page);
                    await rest(page);
                    const before = asked();
                    expect(before).toHaveLength(3);

                    await openAndCloseFinder(page);
                    await openAndCloseFinder(page);
                    expect(asked()).toEqual(before);

                    // A move the person makes still counts. A short drag on a phone can stay in the same cell, and a slow
                    // machine can send the request of one drag during the next.
                    await expect(async () => {
                        await drag(page);
                        await rest(page);
                        expect(asked().length).toBeGreaterThan(before.length);
                    }).toPass({ timeout: 15_000 });
                    expect(asked()[3]).not.toBe(HERE_ASKED);
                    expect(net.foreign).toEqual([]);
                });
            }
        }
    }
});
